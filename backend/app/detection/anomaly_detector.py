import numpy as np
from sklearn.ensemble import IsolationForest


class AnomalyDetector:

    def __init__(
        self,
        contamination: float = 0.05,
        random_state: int = 42,
    ):
        self.model = IsolationForest(
            contamination=contamination,
            random_state=random_state,
        )

    def fit(self, features: np.ndarray):
        self.model.fit(features)

    def predict(self, features: np.ndarray):
        predictions = self.model.predict(features)

        scores = self.model.decision_function(features)

        return predictions, scores